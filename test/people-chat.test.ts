import { mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { PeopleChat } from "../server/people-chat";
import { PEOPLE_PAGE_SIZE, peopleMessagesRpc, peopleSendRpc } from "../shared/people-chat";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "dovspace-people-"));
  roots.push(root);
  let now = Date.UTC(2026, 0, 3);
  const open = () => new PeopleChat(root, () => now);
  const store = open();
  const [a, b, c] = await Promise.all(["Robin", "Sam", "Sam"].map(name => store.enroll({ name })));
  return { root, open, store, a: a!, b: b!, c: c!, setTime: (time: number) => { now = time; } };
}

it("only pairs the redeemer of a current, unexpired invite and never exposes credentials or a directory", async () => {
  const { store, root, a, b, c, setTime } = await fixture();
  expect(await store.list(b)).toEqual({ profile: b.profile, contacts: [] });
  expect(await store.list(c)).toEqual({ profile: c.profile, contacts: [] });
  const old = await store.invite(a);
  const expiring = await store.invite(a);
  await expect(store.pair({ token: b.token, code: old.code })).rejects.toThrow("Invitation unavailable.");
  setTime(Date.parse(expiring.expiresAt));
  await expect(store.pair({ token: b.token, code: expiring.code })).rejects.toThrow("Invitation unavailable.");
  const { code } = await store.invite(a);
  const folder = join(root, "people-chat"), file = join(folder, "people.json");
  const saved = await readFile(file, "utf8");
  for (const secret of [code, old.code, expiring.code, a.token, b.token, c.token]) expect(saved).not.toContain(secret);
  expect((await stat(folder)).mode & 0o777).toBe(0o700);
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  await expect(store.pair({ token: a.token, code })).rejects.toThrow("Invitation unavailable.");
  await expect(store.pair({ token: "wrong-key", code })).rejects.toThrow("Messaging access unavailable.");
  const [first, second] = await Promise.allSettled([store.pair({ token: b.token, code }), store.pair({ token: c.token, code })]);
  expect(first).toEqual({ status: "fulfilled", value: { contact: a.profile } });
  expect(second.status).toBe("rejected");
  await expect(store.pair({ token: b.token, code })).rejects.toThrow("Invitation unavailable.");
  expect(await store.list(a)).toEqual({ profile: a.profile, contacts: [{ ...b.profile, preview: null, updatedAt: null, latestSequence: 0 }] });
  expect(await store.list(b)).toEqual({ profile: b.profile, contacts: [{ ...a.profile, preview: null, updatedAt: null, latestSequence: 0 }] });
  expect(await store.list(c)).toEqual({ profile: c.profile, contacts: [] });
  const spoof = { token: b.token, peerId: a.profile.id, clientRequestId: "guess", text: "hello", senderId: c.profile.id };
  expect(peopleSendRpc.input.safeParse(spoof).success).toBe(false);
  for (const [token, peerId] of [[c.token, a.profile.id], [a.token, c.profile.id], [c.token, c.profile.id], ["wrong-key", b.profile.id], [a.token, "unknown"]] as const) {
    await expect(store.messages({ token, peerId })).rejects.toThrow("Messaging access unavailable.");
    await expect(store.send({ token, peerId, clientRequestId: "guess", text: "hello" })).rejects.toThrow("Messaging access unavailable.");
  }
  await store.stop();
});

it("keeps both senders' sequence, retries and bidirectional pages across a sealed segment and restart", async () => {
  const { store, root, open, a, b, c } = await fixture();
  await store.pair({ token: b.token, code: (await store.invite(a)).code });
  const ab = { token: a.token, peerId: b.profile.id }, ba = { token: b.token, peerId: a.profile.id };
  const request = { ...ab, clientRequestId: "same-key", text: " hello " };
  const [first, retry, reply] = await Promise.all([store.send(request), store.send(request), store.send({ ...ba, clientRequestId: "same-key", text: "reply" })]);
  expect(first).toEqual(retry);
  expect(first.message).toMatchObject({ sequence: 1, senderId: a.profile.id, text: " hello " });
  expect(reply.message).toMatchObject({ sequence: 2, senderId: b.profile.id });
  expect(reply.message.at).toBe(first.message.at);
  expect((await store.list(a)).contacts[0]?.latestSequence).toBe(reply.message.sequence);
  const last = 2 * PEOPLE_PAGE_SIZE + 3;
  for (let i = 3; i <= last; i++) await store.send({ ...ba, clientRequestId: `k${i}`, text: `message ${i}` });
  await store.stop();
  const reopened = open();
  expect(await reopened.send(request)).toEqual(first);
  await expect(reopened.send({ ...request, text: "hello" })).rejects.toThrow(/different text/);
  const latest = await reopened.messages(ab);
  expect(latest.messages.map(m => m.sequence)).toEqual(Array.from({ length: PEOPLE_PAGE_SIZE }, (_, i) => last - PEOPLE_PAGE_SIZE + i + 1));
  expect(latest).toMatchObject({ hasOlder: true, hasNewer: false });
  const older = await reopened.messages({ ...ab, before: latest.messages[0]!.sequence });
  const oldest = await reopened.messages({ ...ab, before: older.messages[0]!.sequence });
  expect(oldest).toMatchObject({ messages: [first.message, reply.message, { sequence: 3 }], hasOlder: false, hasNewer: true });
  const catchup = await reopened.messages({ ...ba, after: oldest.messages.at(-1)!.sequence });
  expect(catchup).toEqual(older);
  expect(await reopened.messages({ ...ba, after: catchup.messages.at(-1)!.sequence })).toEqual(latest);
  expect(await reopened.messages({ ...ab, after: last })).toEqual({ messages: [], hasOlder: true, hasNewer: false });
  expect(await reopened.messages({ ...ab, before: 1 })).toEqual({ messages: [], hasOlder: false, hasNewer: true });
  expect(peopleMessagesRpc.input.safeParse({ ...ab, before: 2, after: 1 }).success).toBe(false);
  expect((await reopened.list(a)).contacts).toEqual([{ ...b.profile, preview: `message ${last}`, updatedAt: latest.messages.at(-1)!.at, latestSequence: last }]);
  expect((await reopened.list(c)).contacts).toEqual([]);
  const continued = await reopened.send({ ...ab, clientRequestId: "next", text: "continued" });
  expect(continued.message.sequence).toBe(last + 1);
  const folder = join(root, "people-chat");
  for (const file of await readdir(folder)) expect((await stat(join(folder, file))).mode & 0o777).toBe(0o600);
  await reopened.stop();
});

it("does not overwrite an incompatible store or follow a symlink to host data", async () => {
  const { store, root, open, a } = await fixture();
  await store.stop();
  const path = join(root, "people-chat", "people.json"), future = '{"version":9,"history":"preserve"}';
  await writeFile(path, future);
  const reopened = open();
  await expect(reopened.enroll({ name: "New" })).rejects.toThrow(/could not be read/);
  expect(await readFile(path, "utf8")).toBe(future);
  const outside = join(root, "outside");
  await writeFile(outside, future);
  await rm(path); await symlink(outside, path);
  await expect(reopened.invite(a)).rejects.toThrow(/could not be read/);
  expect(await readFile(outside, "utf8")).toBe(future);
  await reopened.stop();
});
