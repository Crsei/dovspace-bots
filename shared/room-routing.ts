import type { AutonomousWork } from "./autonomy";
import type { Collaboration, TeamMessage } from "./team-chat";

export interface ReplyAddress {
  id: string;
  root: string;
  botRef?: string;
}

export function replyAddress(message: TeamMessage): ReplyAddress {
  const bot = message.author.kind === "bot" ? message.author.botRef : null;
  return { id: message.id, root: message.threadRef ?? message.id, ...(bot && { botRef: bot }) };
}

type Source = Pick<AutonomousWork | Collaboration, "ownerRef" | "sourceRef">;
interface AddressInput {
  lead: string;
  active: readonly string[];
  mentions: string[];
  discussionOnly?: boolean;
  reply?: ReplyAddress | null;
  collaborations: readonly Source[];
  works: readonly Source[];
}

/** Address by stable identity. A missing recipient is an error, never a reason to route to the lead. */
export function roomRecipients(input: AddressInput) {
  if (input.discussionOnly) return { kind: "discussion", ids: [] } as const;
  if (input.mentions.length) return { kind: "mention", ids: input.mentions } as const;
  const { reply, lead, active } = input;
  if (!reply) return { kind: "default", ids: [lead, ...active] } as const;
  if (reply.botRef) return { kind: "reply", ids: [reply.botRef] } as const;
  for (const id of [reply.id, reply.root]) {
    const owner = input.works.find(w => w.sourceRef === id) ?? input.collaborations.findLast(c => c.sourceRef === id);
    if (owner) return { kind: "owner", ids: [owner.ownerRef] } as const;
  }
  return { kind: "default", ids: [lead] } as const;
}
