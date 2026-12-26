import { newRoutineId, RoutineSchema, type Routine, type RoutineSchedule } from "../shared/bot";
import type { PmScope } from "../shared/pm";
import { formatLocalDateTime, scheduleFrom, validTimeZone } from "../shared/routines";

export const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

export interface RoutineDraft {
  name: string;
  prompt: string;
  type: RoutineSchedule["kind"];
  time: string;
  weekdays: number[];
  minutes: string;
  expression: string;
  at: string;
  timeZone: string;
  eventTypes: string;
  aggregateKinds: string;
  projectIds: string[];
  debounceMs: string;
  target: Routine["target"];
  outputKind: Routine["pmOutput"]["kind"];
  taskId: string;
  documentId: string;
  documentTitle: string;
  taskTitle: string;
  taskDescription: string;
  taskPriority: string;
  taskDueDate: string;
  resultsChatId: string | null;
}

const blankTask = { taskId: "", taskTitle: "", taskDescription: "", taskPriority: "", taskDueDate: "" };

export function chooseRoutineProject(draft: RoutineDraft, target: Exclude<Routine["target"], undefined>): RoutineDraft {
  if (target === draft.target || (target && target.workspaceId === draft.target?.workspaceId && target.projectId === draft.target.projectId)) return draft;
  return {
    ...draft, ...blankTask, target, projectIds: target ? [target.projectId] : [],
    documentId: "", documentTitle: "", resultsChatId: null, outputKind: "none",
  };
}

export function routineDraft(routine: Routine | null, hostTimeZone?: string, scope?: PmScope): RoutineDraft {
  const schedule = routine?.schedule;
  const output = routine?.pmOutput;
  const at = schedule?.kind === "once" ? new Date(schedule.at) : null;
  const savedZone = schedule && "timeZone" in schedule ? schedule.timeZone : undefined;
  const timeZone = savedZone ?? (at && !hostTimeZone ? "UTC" : "");
  const projectIds = schedule?.kind === "pm-event" ? schedule.projectIds : [];
  let target = routine ? routine.target : null;
  if (target === undefined && scope?.workspaceId && projectIds.length <= 1) {
    const projectId = (output?.kind === "document" ? output.projectId : null) ?? projectIds[0] ??
      (output?.kind !== "none" ? scope.defaultProjectId ?? scope.projectIds[0] : null);
    if (projectId) target = { workspaceId: scope.workspaceId, projectId };
  }
  return {
    name: routine?.name ?? "",
    prompt: routine?.prompt ?? "",
    type: schedule?.kind ?? "daily",
    time: schedule?.kind === "daily" ? schedule.time : "09:00",
    weekdays: schedule?.kind === "daily" ? schedule.weekdays : WEEKDAYS.map((_, i) => i),
    minutes: schedule?.kind === "interval" ? String(schedule.minutes) : "60",
    expression: schedule?.kind === "cron" ? schedule.expression : "0 9 * * 1-5",
    at: at && Number.isFinite(at.getTime())
      ? formatLocalDateTime(at, validTimeZone(timeZone) ? timeZone : hostTimeZone ?? "UTC") : "",
    timeZone,
    eventTypes: schedule?.kind === "pm-event" ? schedule.eventTypes.join(", ") : "",
    aggregateKinds: schedule?.kind === "pm-event" ? schedule.aggregateKinds.join(", ") : "",
    projectIds,
    debounceMs: schedule?.kind === "pm-event" ? String(schedule.debounceMs) : "5000",
    target,
    outputKind: output?.kind ?? "none",
    taskId: output?.kind === "task" || output?.kind === "comment" ? output.taskId : "",
    documentId: output?.kind === "document" ? output.documentId ?? "" : "",
    documentTitle: output?.kind === "document" ? output.title ?? "" : "",
    taskTitle: output?.kind === "task" ? output.title ?? "" : "",
    taskDescription: output?.kind === "task" ? output.description ?? "" : "",
    taskPriority: output?.kind === "task" ? output.priority ?? "" : "",
    taskDueDate: output?.kind === "task" ? output.dueDate ?? "" : "",
    resultsChatId: routine?.resultsChatId ?? null,
  };
}

const scheduleFields = {
  daily: ["time", "weekdays", "timeZone"],
  interval: ["minutes"],
  cron: ["expression", "timeZone"],
  once: ["at", "timeZone"],
  webhook: [],
  "pm-event": ["eventTypes", "aggregateKinds", "projectIds", "debounceMs", "target"],
} satisfies Record<RoutineSchedule["kind"], (keyof RoutineDraft)[]>;

const splitList = (text: string) => [...new Set(text.split(",").map((value) => value.trim()).filter(Boolean))];

/** Preview and save use the same conversion, including the host zone for unzoned dates. */
export function scheduleFromDraft(draft: RoutineDraft, initial: RoutineDraft, existing: Routine | null, now: Date, hostTimeZone?: string): RoutineSchedule {
  const same = (key: keyof RoutineDraft) => draft[key] === initial[key];
  if (existing && same("type") && scheduleFields[draft.type].every(same)) return existing.schedule;
  const timeZone = draft.timeZone.trim();
  switch (draft.type) {
    case "daily": return scheduleFrom({ type: "daily", time: draft.time.trim(), weekdays: draft.weekdays, timeZone }, now);
    case "interval": return scheduleFrom({ type: "interval", every_minutes: Number(draft.minutes) }, now);
    case "cron": return scheduleFrom({ type: "cron", expression: draft.expression, timeZone }, now);
    case "once":
      if (!timeZone && !hostTimeZone) throw new Error("Enter an IANA time zone when the host time zone is unavailable.");
      return scheduleFrom({ type: "once", at: draft.at.trim(), timeZone }, now, hostTimeZone);
    case "webhook": return { kind: "webhook" };
    case "pm-event": {
      const saved = existing?.schedule.kind === "pm-event" ? existing.schedule : null;
      const debounceMs = draft.debounceMs.trim() ? Number(draft.debounceMs) : 5_000;
      if (!Number.isInteger(debounceMs) || debounceMs < 0 || debounceMs > 300_000) throw new Error("Enter a delay from 0 to 300000 milliseconds.");
      return {
        kind: "pm-event",
        eventTypes: saved && same("eventTypes") ? saved.eventTypes : splitList(draft.eventTypes),
        aggregateKinds: saved && same("aggregateKinds") ? saved.aggregateKinds : splitList(draft.aggregateKinds),
        projectIds: draft.target ? [draft.target.projectId] : draft.projectIds,
        debounceMs,
      };
    }
  }
}

export class RoutineTimingError extends Error {
  constructor(readonly type: RoutineSchedule["kind"], cause: Error) {
    super(cause.message, { cause });
  }
}

/** Apply the form to the current routine without regenerating its identity or hidden options. */
export function routineFromDraft(draft: RoutineDraft, initial: RoutineDraft, existing: Routine | null, now: Date, hostTimeZone?: string): Routine {
  let schedule: RoutineSchedule;
  try {
    schedule = scheduleFromDraft(draft, initial, existing, now, hostTimeZone);
  } catch (error) {
    if (error instanceof Error) throw new RoutineTimingError(draft.type, error);
    throw error;
  }
  const { target, outputKind, taskId } = draft;
  const legacyEvent = target === undefined && existing?.schedule.kind === "pm-event";
  const legacyOutput = target === undefined && existing?.pmOutput.kind === outputKind;
  if (!target && ((schedule.kind === "pm-event" && !legacyEvent) || (outputKind !== "none" && !legacyOutput))) {
    throw new Error("Choose a project first.");
  }
  if ((outputKind === "comment" || outputKind === "task") && !taskId) throw new Error("Choose a task first.");
  const old = target === initial.target ? existing?.pmOutput : undefined;
  const field = (key: "documentTitle" | "taskTitle" | "taskDescription" | "taskPriority" | "taskDueDate", previous?: string | null) =>
    draft[key] === initial[key] && previous !== undefined ? previous : draft[key].trim() || null;
  const pmOutput = (() => {
    switch (outputKind) {
      case "none": return { kind: outputKind };
      case "comment": return { kind: outputKind, taskId };
      case "document": {
        const saved = old?.kind === "document" ? old : null;
        return {
          kind: outputKind, projectId: target?.projectId ?? saved?.projectId ?? null,
          documentId: draft.documentId || null, title: field("documentTitle", saved?.title),
        };
      }
      case "task": {
        const saved = old?.kind === "task" && taskId === old.taskId ? old : null;
        const changes = {
          title: field("taskTitle", saved?.title), description: field("taskDescription", saved?.description),
          priority: field("taskPriority", saved?.priority), dueDate: field("taskDueDate", saved?.dueDate),
          labels: saved?.labels ?? null, assigneeId: saved?.assigneeId ?? null, startDate: saved?.startDate ?? null,
        };
        if (Object.values(changes).every((value) => value === null)) throw new Error("Choose at least one task field to update.");
        return { kind: outputKind, taskId, ...changes };
      }
    }
  })();
  const result = RoutineSchema.safeParse({
    ...existing,
    id: existing?.id ?? newRoutineId(),
    createdAt: existing?.createdAt ?? now.toISOString(),
    ...(existing && schedule !== existing.schedule && schedule.kind !== "pm-event" && schedule.kind !== "webhook" ? { scheduledFrom: now.toISOString() } : {}),
    name: draft.name.trim(),
    prompt: existing && draft.prompt === initial.prompt ? existing.prompt : draft.prompt.trim(),
    ...(target !== undefined ? { target } : {}),
    schedule,
    pmOutput,
    resultsChatId: draft.resultsChatId,
  });
  if (!result.success) throw new Error("Check the automation name, instructions, event filters and output fields.");
  return result.data;
}
