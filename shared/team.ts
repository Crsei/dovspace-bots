import { MAX_ACTIVE_PARTICIPANTS, TeamSchema, type Bot, type Team, type TeamLogo, type TeamSeat } from "./bot";
import type { PmScope } from "./pm";

const ROSTER_MAX = 40;

export function teamLogoOf(team: Pick<Team, "id" | "logo">): TeamLogo {
  return team.logo ?? { seed: team.id, palette: null, imageUrl: null };
}

export function isTeamMember(team: Team, botId: string): boolean {
  return team.leadBotId === botId || team.memberIds.includes(botId);
}

/** Only a unique membership may provide implicit context for a private chat. */
export function teamOf(botId: string, teams: readonly Team[], teamId?: string): Team | null {
  let match: Team | null = null;
  for (const team of teams) {
    if ((teamId !== undefined && team.id !== teamId) || !isTeamMember(team, botId)) continue;
    if (match) return null;
    match = team;
  }
  return match;
}

export function teamDuty(team: Team, botId: string): string {
  return team.seats?.find(seat => seat.botId === botId)?.duty.trim() ?? "";
}

/** Pass the project-authorized roster, not the host's list of bots. */
export function activeParticipantIds(team: Team, members: readonly Bot[]): string[] {
  const ids: string[] = [];
  for (const seat of team.seats ?? []) {
    if (seat.active && seat.botId !== team.leadBotId && team.memberIds.includes(seat.botId)
        && !ids.includes(seat.botId) && members.some(bot => !bot.archived && bot.id === seat.botId)) {
      ids.push(seat.botId);
      if (ids.length === MAX_ACTIVE_PARTICIPANTS) break;
    }
  }
  return ids;
}

export function teamBots(team: Team, bots: readonly Bot[]): { lead: Bot | null; members: Bot[] } {
  const live = (id: string) => bots.find((bot) => bot.id === id && !bot.archived) ?? null;
  const lead = team.leadBotId ? live(team.leadBotId) : null;
  const members = team.memberIds
    .filter((id) => id !== team.leadBotId)
    .map(live)
    .filter((bot): bot is Bot => bot !== null);
  return { lead, members };
}

function rosterLine(team: Team, bot: Bot): string {
  const about = teamDuty(team, bot.id) || [bot.title, bot.description].filter((part) => part.trim()).join(" — ");
  return `- ${bot.name} (${bot.id})${team.leadBotId === bot.id ? " (Chief of Staff)" : ""}${about ? `: ${about}` : ""}`;
}

/** The team section appended to each member's prompt. */
export function teamPrompt(team: Team, bot: Bot, bots: readonly Bot[], handoff = false): string {
  if (!isTeamMember(team, bot.id) || bot.archived) throw new Error("This bot is no longer on the team.");
  const { lead, members } = teamBots(team, bots);
  const duty = teamDuty(team, bot.id);
  const isLead = lead?.id === bot.id;
  const others = [...(lead && !isLead ? [lead] : []), ...members.filter((member) => member.id !== bot.id)].slice(0, ROSTER_MAX);
  const name = team.name.trim() || "Untitled";
  const parts = [
    isLead
      ? `You are the Chief of Staff of the "${name}" team and the user's main contact for it. Own the outcome and never invent a teammate's progress or result.`
      : `You are on the "${name}" team.${lead ? ` ${lead.name} leads it.` : ""}`,
    duty ? `Your duty on this team: ${duty}` : "",
    handoff || bot.contactBots === "off"
      ? "Answer the assignment yourself. Do not delegate."
      : "Only when explicitly asked, delegate a self-contained sub-task to a teammate with ask_bot. The target's PM scope is the intersection of both scopes. A handoff cannot delegate again or approve writes for another chat.",
    team.sharedInstructions.trim()
      ? `Shared instructions for the team. The user manages them; you cannot edit them.\n${team.sharedInstructions.trim()}`
      : "",
    others.length ? `Teammates:\n${others.map(other => rosterLine(team, other)).join("\n")}` : "",
  ];
  return parts.filter(Boolean).join("\n\n");
}

export interface TeamDraft {
  name: string;
  logo: TeamLogo | null;
  leadBotId: string | null;
  memberIds: string[];
  seats?: TeamSeat[];
  sharedInstructions: string;
}

/** A seat belongs to one team, never to the reusable bot profile. */
export function saveTeam(
  teams: readonly Team[],
  id: string | null,
  draft: TeamDraft,
  newId: string,
  now = new Date().toISOString(),
): Team[] {
  const teamId = id ?? newId;
  const joining = new Set(draft.memberIds);
  const existing = teams.find((team) => team.id === teamId);
  const seats = (draft.seats ?? existing?.seats ?? []).flatMap(seat => {
    if (!joining.has(seat.botId)) return [];
    const duty = seat.duty.trim();
    const active = seat.active && seat.botId !== draft.leadBotId;
    return duty || active ? [{ botId: seat.botId, duty, active }] : [];
  });
  const team = TeamSchema.parse({
    id: teamId,
    name: draft.name.trim() || "Untitled team",
    logo: draft.logo,
    leadBotId: draft.leadBotId && joining.has(draft.leadBotId) ? draft.leadBotId : null,
    memberIds: [...joining],
    ...(seats.length ? { seats } : {}),
    sharedInstructions: draft.sharedInstructions,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  });
  return existing ? teams.map(candidate => candidate.id === teamId ? team : candidate) : [...teams, team];
}

export function withoutBot(teams: readonly Team[], botId: string, now = new Date().toISOString()): Team[] {
  return teams.map((team) =>
    team.memberIds.includes(botId) || team.leadBotId === botId
      ? {
          ...team,
          memberIds: team.memberIds.filter((id) => id !== botId),
          ...(team.seats && { seats: team.seats.filter(seat => seat.botId !== botId) }),
          leadBotId: team.leadBotId === botId ? null : team.leadBotId,
          updatedAt: now,
        }
      : team,
  );
}

export const OTHER_BOTS_TAB = "other";

export interface TeamTab {
  id: string;
  team: Team | null;
  bots: Bot[];
}

export function teamTabs(teams: readonly Team[], bots: readonly Bot[]): TeamTab[] {
  if (teams.length === 0) return [];
  const byId = new Map(bots.map((bot) => [bot.id, bot]));
  const teamed = new Set<string>();
  const tabs: TeamTab[] = teams.map((team) => {
    const ids = [...(team.leadBotId ? [team.leadBotId] : []), ...team.memberIds.filter((id) => id !== team.leadBotId)];
    for (const id of ids) teamed.add(id);
    return { id: team.id, team, bots: ids.flatMap((id) => (byId.get(id) ? [byId.get(id)!] : [])) };
  });
  const others = bots.filter((bot) => !teamed.has(bot.id));
  return others.length ? [...tabs, { id: OTHER_BOTS_TAB, team: null, bots: others }] : tabs;
}

/**
 * A handoff may use only what both bots may use. Both workspace-only scopes
 * stay workspace-only; if either side restricts projects, the intersection
 * must be non-empty and never falls back to workspace scope.
 */
export function handoffScope(caller: PmScope, target: PmScope): PmScope | null {
  if (!caller.workspaceId || caller.workspaceId !== target.workspaceId) return null;
  if (caller.projectIds.length === 0 && target.projectIds.length === 0) {
    return { workspaceId: caller.workspaceId, projectIds: [], defaultProjectId: null, snapshotAt: new Date().toISOString() };
  }
  const projectIds = caller.projectIds.filter((id) => target.projectIds.includes(id));
  if (projectIds.length === 0) return null;
  return {
    workspaceId: caller.workspaceId,
    projectIds,
    defaultProjectId: projectIds[0]!,
    snapshotAt: new Date().toISOString(),
  };
}
