import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const PEOPLE_CONTACT_LIMIT = 128;
export const PEOPLE_PAGE_SIZE = 40;
const name = z.string().max(64).trim().min(1);
const token = z.string().min(1).max(96);
const code = z.string().min(1).max(96);
const sequence = z.number().int().safe().nonnegative();
const text = z.string().min(1).max(4000).refine(value => value.trim().length > 0);
const auth = z.object({ token }).strict();
const thread = auth.extend({ peerId: z.string().min(1).max(64) });
export const PersonProfileSchema = z.object({ id: z.string().uuid(), name });
const contact = PersonProfileSchema.extend({ preview: z.string().max(160).nullable(), updatedAt: z.string().datetime().nullable(), latestSequence: sequence });
export const PeopleMessageSchema = z.object({ sequence: sequence.positive(), senderId: z.string().uuid(), text, at: z.string().datetime() });
export type PersonProfile = z.infer<typeof PersonProfileSchema>;
export type PersonContact = z.infer<typeof contact>;
export type PeopleMessage = z.infer<typeof PeopleMessageSchema>;

export const personEnrollRpc = defineRpc({ name: "bots.people.enroll", input: z.object({ name }).strict(), output: z.object({ token, profile: PersonProfileSchema }) });
export const personInviteRpc = defineRpc({ name: "bots.people.invite", input: auth, output: z.object({ code, expiresAt: z.string().datetime() }) });
export const personPairRpc = defineRpc({ name: "bots.people.pair", input: auth.extend({ code }), output: z.object({ contact: PersonProfileSchema }) });
export const peopleListRpc = defineRpc({ name: "bots.people.list", input: auth, output: z.object({ profile: PersonProfileSchema, contacts: z.array(contact).max(PEOPLE_CONTACT_LIMIT) }) });
export const peopleMessagesRpc = defineRpc({
  name: "bots.people.messages", input: thread.extend({ before: sequence.positive().optional(), after: sequence.optional() })
    .refine(value => value.before === undefined || value.after === undefined, "Choose one page direction."),
  output: z.object({ messages: z.array(PeopleMessageSchema).max(PEOPLE_PAGE_SIZE), hasOlder: z.boolean(), hasNewer: z.boolean() }),
});
export const peopleSendRpc = defineRpc({ name: "bots.people.send", input: thread.extend({ clientRequestId: z.string().min(1).max(128), text }), output: z.object({ message: PeopleMessageSchema }) });
