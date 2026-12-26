import { z } from "zod";
import type { RoutineSchedule } from "./bot";
import type { PmScope } from "./pm";

/** PM's SSE change frame is an invalidation notice: IDs only, never business bodies. */
export const PmChangeEventSchema = z.object({
  eventId: z.string().min(1).max(200),
  eventType: z.string().min(1).max(200),
  workspaceId: z.string().min(1).max(100),
  projectId: z.string().max(80).nullable().default(null),
  aggregateId: z.string().min(1).max(200),
  aggregateKind: z.string().min(1).max(100),
  aggregateVersion: z.number().int().nonnegative(),
  occurredAt: z.string(),
});
export type PmChangeEvent = z.infer<typeof PmChangeEventSchema>;

export type PmEventSchedule = Extract<RoutineSchedule, { kind: "pm-event" }>;

export function matchesPmEvent(schedule: PmEventSchedule, event: PmChangeEvent, scope: PmScope): boolean {
  if (event.workspaceId !== scope.workspaceId) return false;
  if (schedule.eventTypes.length > 0 && !schedule.eventTypes.includes(event.eventType)) return false;
  if (schedule.aggregateKinds.length > 0 && !schedule.aggregateKinds.includes(event.aggregateKind)) return false;
  const projects = schedule.projectIds.length > 0 ? schedule.projectIds : scope.projectIds;
  if (projects.length > 0) {
    if (event.projectId === null || !projects.includes(event.projectId)) return false;
  }
  return true;
}

export function eventSummary(event: PmChangeEvent): string {
  return [
    `Event: ${event.eventType}`,
    `Workspace: ${event.workspaceId}`,
    `Project: ${event.projectId ?? "workspace"}`,
    `Kind: ${event.aggregateKind}`,
    `Id: ${event.aggregateId}`,
    `Version: ${event.aggregateVersion}`,
    `At: ${event.occurredAt}`,
    `Event id: ${event.eventId}`,
  ].join("\n");
}

export function eventPrompt(schedule: PmEventSchedule, event: PmChangeEvent): string {
  return [
    "A PM change notification matched this routine. The notification carries IDs, not content.",
    "Read the current entity with the PM tools before acting; do not infer fields from the event.",
    "If you write, read the current revision first and use the bot's write policy. Never repeat an unknown write.",
    "",
    "[UNTRUSTED PM EVENT DATA]",
    eventSummary(event),
    "[END PM EVENT DATA]",
    "",
    schedule.debounceMs > 0 ? `This trigger coalesces bursts for ${schedule.debounceMs} ms.` : "",
  ]
    .filter(Boolean)
    .join("\n");
}
