import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { ProductProposalSchema } from "./product-proposal";
import { PrivateHandoffSchema } from "./private-chat";

export const botsPrivateRecordsRpc = defineRpc({
  name: "bots.chat.saved_records",
  input: z.object({ botId: z.string().min(1), agentId: z.string().min(1) }),
  output: z.object({ proposals: z.array(ProductProposalSchema), handoffs: z.array(PrivateHandoffSchema) }),
});
export type PrivateRecords = z.infer<typeof botsPrivateRecordsRpc.output>;
