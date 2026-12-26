import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { WorkScopeSchema } from "./work-scope";

const id = z.string().min(1).max(200);
const when = z.iso.datetime();
export const intervals = [15, 60, 360, 1440] as const;
export const watchOptions = z.strictObject({
  interval: z.literal(intervals),
  botRef: id.nullable(),
  destination: z.enum(["inbox", "devices"]),
  staleEvidence: z.boolean(),
});
export type WatchOptions = z.infer<typeof watchOptions>;
export const riskType = z.enum(["unknown", "failed", "blocked", "quiet", "overdue", "regression", "stale"]);
export type RiskType = z.infer<typeof riskType>;
const target = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("work"), workId: id }),
  z.object({ kind: z.literal("delivery"), deliveryId: id, taskRef: id }),
]);
const receipt = z.object({
  at: when, trigger: z.enum(["manual", "scheduled"]), outcome: z.enum(["checked", "unavailable"]),
  active: z.number().int().nonnegative(), added: z.number().int().nonnegative(), resolved: z.number().int().nonnegative(),
  notification: z.enum(["none", "muted", "inbox", "submitted", "unavailable"]),
});
export type RiskReceipt = z.infer<typeof receipt>;
// Durable state contains references only. Resolve titles after checking current project access.
export const riskWatchState = z.object({
  options: watchOptions, paused: z.boolean(), nextAt: when.nullable(), mutedUntil: when.nullable(),
  receipts: z.array(receipt).max(10),
  active: z.array(z.object({ target, reasons: z.array(riskType), alertId: z.uuid(), at: when, unread: z.boolean() })),
});
export type RiskWatchState = z.infer<typeof riskWatchState>;
export const riskWatchSummary = riskWatchState.omit({ active: true });
export type RiskWatchSummary = z.infer<typeof riskWatchSummary>;
export const watchCommand = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("configure"), options: watchOptions }),
  z.strictObject({ kind: z.literal("pause") }), z.strictObject({ kind: z.literal("resume") }),
  z.strictObject({ kind: z.literal("mute"), hours: z.literal([0, 1, 8, 24]) }),
  z.strictObject({ kind: z.literal("check") }),
]);
export type WatchCommand = z.infer<typeof watchCommand>;
export const riskWatchRpc = defineRpc({name: "bots.team.watch.change", input: z.strictObject({scope: WorkScopeSchema,
  revision: z.number().int().nonnegative(), action: watchCommand }), output: z.object({ revision: z.number().int().nonnegative() }) });
const alert = z.object({scope: WorkScopeSchema, target, title: z.string(), alertId: z.uuid(), at: when, reasons: z.array(riskType)});
export type RiskAlert = z.infer<typeof alert>;
export const riskInboxRpc = defineRpc({ name: "bots.team.watch.inbox", input: z.strictObject({}),
  output: z.object({ alerts: z.array(alert), unavailable: z.boolean() }) });
export const acknowledgeRiskRpc = defineRpc({ name: "bots.team.watch.acknowledge", input: z.strictObject({scope: WorkScopeSchema, alertId: z.uuid()}),
  output: z.object({ acknowledged: z.boolean() }) });
export const riskChanges = defineSubscription({name: "bots.team.watch.changes", input: z.strictObject({}), event: z.strictObject({})});
