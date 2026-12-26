import { z } from "zod";
import type { Bot } from "../shared/bot";

const name = z.string().trim().min(1);
const projectPeople = z.object({
  projectId: z.string(),
  participants: z.array(z.object({ userId: z.uuid(), name, jobTitle: z.string().nullable() })),
  teams: z.array(z.object({ name, members: z.array(z.object({ id: z.uuid(), name })) })),
});

export type MemberProject = { workspaceId: string; projectId: string; projectName?: string };
export type ProjectMember = { id: string; name: string; roles: string[] };

// This selects a directory to browse. It never assigns a project to a chat.
export function directoryProject(bot: Bot | undefined, bots: readonly Bot[]): MemberProject | undefined {
  const selected = bot?.pm;
  if (selected?.workspaceId && selected.defaultProjectId && selected.projectIds.includes(selected.defaultProjectId)) {
    return { workspaceId: selected.workspaceId, projectId: selected.defaultProjectId };
  }
  let only: MemberProject | undefined;
  for (const { pm, archived } of bot ? [bot] : bots) {
    if (archived || !pm.workspaceId) continue;
    for (const projectId of pm.projectIds) {
      if (only && (only.workspaceId !== pm.workspaceId || only.projectId !== projectId)) return;
      only = { workspaceId: pm.workspaceId, projectId };
    }
  }
  return only;
}

export function projectMembers(data: unknown, projectId: string) {
  const result = projectPeople.parse(data);
  if (result.projectId !== projectId) throw new Error("Project changed");
  // PM already filters the readable participants and team members. The saved
  // participation IDs can also include revoked users. Never use them as a roster.
  const members = new Map<string, ProjectMember>();
  function add(id: string, name: string, role: string | null) {
    const person = members.get(id) ?? { id, name, roles: [] as string[] };
    if (role && !person.roles.includes(role)) person.roles.push(role);
    members.set(id, person);
  }
  for (const person of result.participants) add(person.userId, person.name, person.jobTitle);
  for (const team of result.teams) for (const person of team.members) add(person.id, person.name, team.name);
  return [...members.values()];
}

export function matchingMembers(members: ProjectMember[], query: string) {
  const search = query.trim().toLocaleLowerCase();
  return members.filter(person => [person.name, ...person.roles].some(s => s.toLocaleLowerCase().includes(search)));
}
