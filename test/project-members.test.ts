import { expect, it } from "vitest";
import { BotSchema } from "../shared/bot";
import { directoryProject, matchingMembers, projectMembers } from "../client/project-members";

const first = "92c9091d-103a-4b4c-827d-856936c9c2c2";
const second = "1b9bfba5-5261-4ecb-bd79-7cf1cfb177b4";
const readable = {
  projectId: "PRJ-001",
  participation: { memberIds: [first, "stale-id"] },
  participants: [{ userId: first, name: "Lin", jobTitle: "Design", avatarDataUrl: "ignored" }],
  teams: [
    { name: "Mobile", members: [{ id: second, name: "Lin" }, { id: first, name: "Lin" }] },
    { name: "Delivery", members: [{ id: first, name: "Lin" }] },
  ],
};

it("combines only readable people, preserving namesakes and searchable duties by ID", () => {
  const rows = projectMembers(readable, "PRJ-001");
  expect(rows).toEqual([
    { id: first, name: "Lin", roles: ["Design", "Mobile", "Delivery"] },
    { id: second, name: "Lin", roles: ["Mobile"] },
  ]);
  expect(matchingMembers(rows, " lin ")).toHaveLength(2);
  expect(matchingMembers(rows, "delivery")).toEqual([rows[0]]);
});

it("rejects another project's response and malformed team identities", () => {
  expect(() => projectMembers(readable, "PRJ-002")).toThrow();
  expect(() => projectMembers({ ...readable, teams: [{ name: "X", members: [{ name: "Lin" }] }] }, "PRJ-001")).toThrow();
  expect(projectMembers({ ...readable, teams: [], participants: [] }, "PRJ-001")).toEqual([]);
});

it("uses an explicit default or a single scoped project without conflating workspace IDs", () => {
  const bot = (workspaceId: string, projectIds: string[], defaultProjectId?: string) => BotSchema.parse({
    id: "lead", provider: "mock", name: "Lead", createdAt: "", updatedAt: "",
    pm: { workspaceId, projectIds, defaultProjectId },
  });
  const one = bot("a", ["PRJ-001"]);
  const multiple = bot("b", ["PRJ-001", "PRJ-002"], "PRJ-002");
  expect(directoryProject(one, [])).toEqual({ workspaceId: "a", projectId: "PRJ-001" });
  expect(directoryProject(multiple, [])).toEqual({ workspaceId: "b", projectId: "PRJ-002" });
  expect(directoryProject(undefined, [one, bot("b", ["PRJ-001"])])).toBeUndefined();
  expect(directoryProject(bot("a", ["PRJ-001", "PRJ-002"], "PRJ-003"), [])).toBeUndefined();
  expect(directoryProject(undefined, [{ ...one, archived: true }])).toBeUndefined();
});
