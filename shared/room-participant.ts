import { z } from "zod";

export const roomMember = z.object({
  id: z.uuid(), name: z.string().min(1), version: z.number().int().positive(),
  assign: z.boolean(), discuss: z.boolean(),
});
export const participation = z.object({ ticket: z.string().min(1).max(128), member: roomMember, expiresAt: z.iso.datetime() });
export type Participation = z.infer<typeof participation>;
export type RoomMember = z.infer<typeof roomMember>;
