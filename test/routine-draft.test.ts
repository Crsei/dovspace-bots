import { describe, expect, it } from "vitest";
import type { Routine } from "../shared/bot";
import { upcomingRuns } from "../shared/routines";
import { chooseRoutineProject, routineDraft, routineFromDraft, scheduleFromDraft } from "../client/routine-draft";

const now = new Date("2026-11-02T12:00:00.000Z");
const routine: Routine = {
  id: "rt-existing",
  createdAt: "2026-02-01T00:00:00.000Z",
  enabled: false,
  name: "PM updates",
  prompt: "Summarize changes.",
  schedule: { kind: "pm-event", eventTypes: ["task.changed"], aggregateKinds: ["task"], projectIds: ["checklists"], debounceMs: 0 },
  pmOutput: {
    kind: "task", taskId: "task-1", title: null, description: "", priority: null, assigneeId: "owner-1",
    startDate: "2026-11-03", dueDate: null, labels: ["routine"],
  },
  resultsChatId: "results-1",
};

describe("routine editing", () => {
  it("clears destinations and hidden task edits when moving a project event to another project", () => {
    const initial = routineDraft({ ...routine, target: { workspaceId: "ws", projectId: "checklists" } });
    const target = { workspaceId: "ws", projectId: "weekly" };
    const moved = chooseRoutineProject(initial, target);
    expect(moved).toMatchObject({ outputKind: "none", taskId: "", documentId: "", resultsChatId: null });
    const edited = routineFromDraft({ ...moved, outputKind: "task", taskId: "task-1", taskPriority: "low" }, initial, routine, now);
    expect(edited.target).toEqual(target);
    expect(edited.schedule).toMatchObject({ projectIds: ["weekly"], eventTypes: ["task.changed"] });
    expect(edited.pmOutput).toMatchObject({ priority: "low", description: null, assigneeId: null, labels: null, startDate: null });
  });

  it("previews the same weekday schedule it saves without requiring instructions to preview", () => {
    const initial = routineDraft(null);
    const draft = { ...initial, timeZone: "America/New_York", weekdays: [1, 2, 3, 4, 5] };
    const friday = new Date("2026-03-06T16:30:00Z");
    const preview = scheduleFromDraft(draft, initial, null, friday, "UTC");
    const saved = routineFromDraft({ ...draft, name: "Check", prompt: "Check progress" }, initial, null, friday, "UTC");
    expect(saved.target).toBeNull();
    expect(saved.schedule).toEqual(preview);
    expect(upcomingRuns(preview, friday, friday, 1)[0]?.toISOString()).toBe("2026-03-09T13:00:00.000Z");
  });

  it("never creates a project output without choosing a project and a task", () => {
    const initial = routineDraft(null);
    const draft = { ...initial, name: "Check", prompt: "Check progress", outputKind: "comment" as const };
    expect(() => routineFromDraft(draft, initial, null, now)).toThrow("Choose a project");
    expect(() => routineFromDraft({ ...draft, target: { workspaceId: "ws", projectId: "p" } }, initial, null, now)).toThrow("Choose a task");
  });
  it("preserves identity, paused state, PM filters, and hidden task changes", () => {
    const initial = routineDraft(routine);
    const edited = routineFromDraft({ ...initial, name: "Renamed", taskPriority: "urgent", eventTypes: "task.created" }, initial, routine, now);
    expect(edited).toEqual({
      ...routine,
      name: "Renamed",
      schedule: { ...routine.schedule, eventTypes: ["task.created"] },
      pmOutput: { ...routine.pmOutput, priority: "urgent" },
    });
  });

  it("preserves a document output's PM project when changing the title and result chat", () => {
    const existing: Routine = { ...routine, pmOutput: { kind: "document", title: null, documentId: null, projectId: "wiki" } };
    const initial = routineDraft(existing);
    const edited = routineFromDraft({ ...initial, documentTitle: "Daily summary", resultsChatId: null }, initial, existing, now);
    expect(edited.pmOutput).toEqual({ kind: "document", title: "Daily summary", documentId: null, projectId: "wiki" });
    expect(edited.resultsChatId).toBeNull();
  });

  it("keeps legacy daily weekdays and schedules the revised time in the selected zone", () => {
    const existing: Routine = { ...routine, schedule: { kind: "daily", weekdays: [3, 5], time: "08:00" } };
    const initial = routineDraft(existing, "UTC");
    const edited = routineFromDraft({ ...initial, time: "09:00", timeZone: " America/New_York " }, initial, existing, now, "UTC");
    expect(upcomingRuns(edited.schedule, now, now, 2).map((date) => date.toISOString())).toEqual([
      "2026-11-04T14:00:00.000Z", "2026-11-06T14:00:00.000Z",
    ]);
  });

  it("edits completed once routines without moving an ambiguous DST instant", () => {
    const existing: Routine = { ...routine, schedule: { kind: "once", at: "2026-11-01T06:30:41.000Z", timeZone: "America/New_York" } };
    const initial = routineDraft(existing, "UTC");
    expect(initial.at).toBe("2026-11-01 01:30");
    const edited = routineFromDraft({ ...initial, prompt: "Revised instructions." }, initial, existing, now, "UTC");
    expect(edited.schedule).toEqual(existing.schedule);
  });

  it("uses the daemon-zone fallback and persists an explicit zone on a new once schedule", () => {
    const initial = routineDraft(null);
    const draft = { ...initial, type: "once" as const, name: "Once", prompt: "Review.", at: "2026-11-04 09:00" };
    expect(routineFromDraft(draft, initial, null, now, "America/New_York").schedule).toEqual({ kind: "once", at: "2026-11-04T14:00:00.000Z" });
    const edited = routineFromDraft({ ...draft, timeZone: "Europe/Prague" }, initial, null, now, "America/New_York");
    expect(edited.schedule).toEqual({ kind: "once", at: "2026-11-04T08:00:00.000Z", timeZone: "Europe/Prague" });
    expect(routineDraft(edited, "America/New_York")).toMatchObject({ at: "2026-11-04 09:00", timeZone: "Europe/Prague" });
  });

  it("rejects numeric offsets as time zones and rejects a nonexistent DST wall time", () => {
    const initial = routineDraft(null);
    const draft = { ...initial, type: "once" as const, name: "Once", prompt: "Review.", at: "2026-03-08 02:30" };
    const before = new Date("2026-03-07T12:00:00.000Z");
    expect(() => routineFromDraft({ ...draft, timeZone: "+01:00" }, initial, null, before, "UTC")).toThrow("IANA time zone");
    expect(() => routineFromDraft({ ...draft, timeZone: "America/New_York" }, initial, null, before, "UTC")).toThrow("YYYY-MM-DD HH:MM");
  });
});
